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
import {
  atBootAccount,
  noticeTo,
  lookAtDaemon,
  userForHint,
  waitingUntil,
} from "../daemon-service.js";
import { escapeControl } from "../escape.js";
import { mcpCommand, sharedMcpNotice } from "../installed-command.js";
import { INTERRUPTED_EXIT_CODE, InterruptedError } from "../interrupted.js";
import { asOtherRelease } from "../other-release.js";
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
  askedTokens,
  GATEWAY_DOWN,
  gatewayServiceStep,
  parseGateway,
  renderNewTokens,
  type GatewayFlags,
} from "../setup-as-gateway.js";
import {
  joinOwnGateway,
  mayStay,
  planOwnJoin,
  readOwnJoin,
  type OwnJoin,
} from "../setup-gateway-join.js";
import {
  checkPublicUrl,
  contextOf,
  gatewayAccess,
  lookAtGateway,
  makeTokens,
  proxyExample,
  runGateway,
  type GatewayAddress,
  type RunningGateway,
  type NewToken,
} from "../setup-gateway.js";
import {
  installSteps,
  parseInstalls,
  requireInstallValues,
  type InstallStep,
} from "../setup-as-install.js";
import type { Version } from "../setup-install.js";
import { setUpFromFlags, setUpFromNpx } from "../setup-copy.js";
import {
  addressProblem,
  busyJoin,
  gatewayNow,
  isJoinedAs,
  joining,
  joinNotes,
  leftJoined,
  NotRestoredError,
  readJoin,
  shownAddress,
  type JoinAnswer,
  type JoinChange,
  type JoinOutcome,
  type PresentJoin,
} from "../setup-join.js";
import {
  busyMessage,
  changeStart,
  lookAtWorker,
  prepareStart,
  readBusy,
  readPlan,
  refreshWorker,
  RESTARTED,
  START_AT_BOOT,
  workerAccess,
  type Start,
  type StepResult,
  type WorkerPlan,
} from "../setup-worker.js";
import { isStdin, tokenOf, type TokenSource } from "../token-source.js";
import type { CommandContext } from "../tree.js";
import { writeDoctorFindings } from "./doctor.js";
import { errorMessage, withStop } from "../../shared/error-message/index.js";

const AGENT_FLAGS = "[--user | --project] [--tool <claude-code|codex>] [--mcp | --no-mcp] [--json]";
const USAGE = `Usage: simlock setup
       simlock setup --as worker [--install-cli] [--join <url> --join-token-file <path|-> [--label <name>]] [--install <platform>:<version>]... [--start-at-login | --start-at-boot] ${AGENT_FLAGS}
       simlock setup --as <gateway|gateway+worker> [--install-cli] [--public-url <https-url>] [--new-operator-token <label>] [--new-join-token <label>] [--label <name>] [--install <platform>:<version>]... [--start-at-login] ${AGENT_FLAGS}
       simlock setup ${AGENT_FLAGS}
`;
const USES = ["worker", "gateway", "gateway+worker"] as const;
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

type Use = (typeof USES)[number];

interface SetupFlags {
  readonly help: boolean;
  readonly json: boolean;
  readonly scope: "user" | "project" | undefined;
  readonly mcp: boolean | undefined;
  readonly tool: AgentTool | undefined;
  readonly as: Use | undefined;
  readonly installCli: boolean;
  readonly start: "login" | "boot" | undefined;
  readonly join: JoinFlags | undefined;
  /** why: the name of the worker that joins, whichever gateway it is. */
  readonly label: string | undefined;
  readonly gateway: GatewayFlags;
  readonly installs: readonly Version[];
}

interface JoinFlags {
  readonly url: string;
  readonly tokenFile: string;
}

const JOIN_TOKEN_FLAGS = { file: "--join-token-file", stdin: "--join-token-file -" };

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
    const others = start === "login" ? ", gateway or gateway+worker" : "";
    throw new UsageError(`--start-at-${start} needs --as worker${others}`);
  }
  if (start === "boot" && parseAs((values.as ?? []) as string[]) !== "worker") {
    throw new UsageError(
      "--start-at-boot starts a worker only. A gateway starts at login: use --start-at-login",
    );
  }
  return start;
}

function parseAs(uses: readonly string[]): SetupFlags["as"] {
  if (uses.length > 1) throw new UsageError("--as can be given once");
  const use = USES.find((known) => known === uses[0]);
  if (uses[0] !== undefined && use === undefined) {
    throw new UsageError("--as takes worker, gateway or gateway+worker");
  }
  return use;
}

function once(values: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const given = (values[name] ?? []) as readonly string[];
  if (given.length > 1) throw new UsageError(`--${name} can be given once`);
  if (given[0]?.trim() === "") throw new UsageError(`--${name} requires a value`);
  return given[0];
}

function parseJoin(
  values: Readonly<Record<string, unknown>>,
  as: SetupFlags["as"],
): JoinFlags | undefined {
  const url = once(values, "join");
  const tokenFile = once(values, "join-token-file");
  const label = once(values, "label");
  if (url === undefined) {
    if (tokenFile !== undefined) throw new UsageError("--join-token-file needs --join <url>");
    if (label !== undefined && as !== "gateway+worker") {
      throw new UsageError("--label needs --join <url>, or --as gateway+worker");
    }
    return undefined;
  }
  if (as !== "worker") throw new UsageError("--join needs --as worker");
  const problem = addressProblem(url);
  if (problem !== undefined) throw new UsageError(`--join ${problem}`);
  if (tokenFile === undefined) {
    throw new UsageError(
      "--join needs --join-token-file <path>, or - to read the token from stdin",
    );
  }
  return { url, tokenFile };
}

const JOIN_OPTIONS = {
  join: { type: "string", multiple: true },
  "join-token-file": { type: "string", multiple: true },
  label: { type: "string", multiple: true },
  "public-url": { type: "string", multiple: true },
  "new-operator-token": { type: "string", multiple: true },
  "new-join-token": { type: "string", multiple: true },
} as const;

/** why: `--token -` and the join token cannot both be the first line of stdin, and what this copy reads there the installed one cannot. */
function stdinReader(argv: readonly string[]): string | undefined {
  if (argv.includes("--install-cli")) return "simlock setup --install-cli";
  const paths = argv.flatMap((word, index) => {
    if (word === "--join-token-file") return [argv[index + 1] ?? ""];
    return word.startsWith("--join-token-file=") ? [word.slice(word.indexOf("=") + 1)] : [];
  });
  const reads = paths.some((path) => path === "-" || isStdin(path, {}));
  return reads ? "simlock setup --join-token-file -" : undefined;
}

function parseInstallCli(value: unknown, as: SetupFlags["as"]): boolean {
  if (value !== true) return false;
  if (as === undefined) {
    throw new UsageError("--install-cli needs --as <worker|gateway|gateway+worker>");
  }
  return true;
}

function parseSetupFlags(argv: readonly string[]): SetupFlags {
  requireInstallValues(argv);
  const values = commandArgs(argv, {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    user: { type: "boolean" },
    project: { type: "boolean" },
    tool: { type: "string", multiple: true },
    mcp: { type: "boolean" },
    "no-mcp": { type: "boolean" },
    as: { type: "string", multiple: true },
    "install-cli": { type: "boolean" },
    "start-at-login": { type: "boolean" },
    "start-at-boot": { type: "boolean" },
    install: { type: "string", multiple: true },
    ...JOIN_OPTIONS,
  });
  if (values.positionals.length > 0) throw new UsageError("setup accepts no arguments");
  exclusive(values.user, values.project, "--user and --project cannot be used together");
  exclusive(values.mcp, values["no-mcp"], "--mcp and --no-mcp cannot be used together");
  const as = parseAs((values.as ?? []) as string[]);
  return {
    help: values.help === true,
    json: values.json === true,
    scope: values.project ? "project" : values.user ? "user" : undefined,
    mcp: values.mcp ? true : values["no-mcp"] ? false : undefined,
    tool: parseTool((values.tool ?? []) as string[]),
    as,
    installCli: parseInstallCli(values["install-cli"], as),
    start: parseStart(values),
    join: parseJoin(values, as),
    label: once(values, "label"),
    installs: parseInstalls((values.install ?? []) as string[], as),
    gateway: parseGateway((name) => once(values, name), as),
  };
}

type StepName =
  | "install-cli"
  | "gateway-service"
  | "gateway"
  | "public-url"
  | "service"
  | "machine"
  | "join"
  | "agents"
  | "operator-token"
  | "join-token";
type Step = (StepResult & { readonly step: StepName }) | InstallStep;

type AsReport = { readonly as: Use; readonly steps: readonly Step[] } & Partial<
  SetupReport & {
    readonly machine: Machine;
    readonly operatorToken: NewToken;
    readonly joinToken: NewToken;
  }
>;

async function failed(context: CommandContext, error: unknown): Promise<StepResult> {
  // why: old settings that did not come back are what the person must read, so nothing runs after them.
  if (error instanceof InterruptedError || error instanceof NotRestoredError) throw error;
  const known = (await asOtherRelease(context, error)) ?? error;
  return { outcome: "failed", reason: errorMessage(known) };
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
    return failed(context, error);
  }
}

interface Join {
  readonly answer: JoinAnswer;
  readonly present: PresentJoin;
}

/** why: a missing token and a worker in use end the command here, before anything changed. */
async function prepareJoin(
  context: CommandContext,
  { join: flags, label }: SetupFlags,
): Promise<Join | undefined> {
  if (flags === undefined) return undefined;
  const { tokenFile, url } = flags;
  const source: TokenSource =
    tokenFile === "-" ? { kind: "stdin" } : { kind: "file", path: tokenFile };
  const token = await tokenOf(source, context.environment, undefined, JOIN_TOKEN_FLAGS);
  const answer = { url, token, label };
  const present = await readJoin(context);
  // why: asked for a join that is there too, since a worker of another release cannot say how it is.
  const busy = await readBusy(context);
  if (busy !== undefined && !isJoinedAs(present, answer)) {
    throw new ServiceFailedError(busyJoin(busy));
  }
  return { answer, present };
}

/** why: a joined worker that was not asked to join stays joined, and the report says so. */
async function leaveJoin(context: CommandContext): Promise<StepResult | undefined> {
  const { url } = await readJoin(context);
  if (url === undefined) return undefined;
  const now = await lookAtDaemon(
    context,
    () => "The worker had not said whether its gateway has it when the wait for it ended.",
    gatewayNow,
  );
  return { outcome: "unchanged", reason: leftJoined(url, now) };
}

async function joinStep(
  context: CommandContext,
  join: Join | undefined,
): Promise<StepResult | undefined> {
  if (join === undefined) return leaveJoin(context);
  const { answer, present } = join;
  return joinThrough(context, present, {
    connected: () => `Connected to ${answer.url}.`,
    work: (change, say) => {
      say(joinNotes(present, answer));
      return change.join(answer, {
        readBusy: (environment) => readBusy({ ...context, environment }),
      });
    },
  });
}

async function joinThrough(
  context: CommandContext,
  present: PresentJoin,
  {
    connected,
    work,
  }: {
    readonly connected: () => string;
    /** why: `say` tells what a join takes away, before it is tried and again in the report. */
    readonly work: (
      change: JoinChange,
      say: (notes: readonly string[]) => void,
    ) => Promise<JoinOutcome>;
  },
): Promise<StepResult> {
  const said: string[] = [];
  const say = (notes: readonly string[]): void => {
    for (const note of notes.filter((text) => !said.includes(text))) {
      said.push(note);
      noticeTo(context.environment)(note);
    }
  };
  try {
    let undone = false;
    const outcome = await joining(
      context,
      present,
      (change) => work(change, say),
      async (putBack) => {
        await putBack();
        undone = true;
      },
    );
    if (!outcome.joined) {
      const back = undone ? " The old settings are back." : "";
      return { outcome: "failed", reason: `${withStop(outcome.reason)}${back}` };
    }
    const reason = [connected(), ...said].join(" ");
    return { outcome: outcome.changed ? "done" : "unchanged", reason };
  } catch (error: unknown) {
    return failed(context, error);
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
          (error: unknown) => failed(context, error),
        );
  try {
    const check = await lookAtDaemon(
      context,
      () => "The worker had not said what this machine has when the wait for it ended.",
      (now) => checkMachine(now, { listVersions: true }),
      () => "The worker has not said yet what this machine has.",
    );
    writeDoctorFindings(context.environment, check.report);
    return { result, check };
  } catch (error: unknown) {
    const why = await failed(context, error);
    return { result: result.outcome === "failed" ? result : why };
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
  context: CommandContext,
  { mcp, scope, tool }: SetupFlags,
): Promise<{ readonly result: StepResult; readonly report?: SetupReport }> {
  if (scope === undefined && tool === undefined && mcp !== true) {
    return { result: { outcome: "skipped" } };
  }
  try {
    const report = await setupAgentTools({
      ...context.environment,
      mcpCommand: await mcpCommand(context.environment),
      scope,
      mcp,
      tool,
      confirm: async () => false,
      interactive: false,
      keepCurrent: true,
    });
    const notice = await sharedMcpNotice(context.environment, report);
    if (notice !== undefined) noticeTo(context.environment)(notice);
    return { result: agentsResult(report), report };
  } catch (error: unknown) {
    return error instanceof SetupMcpFailedError
      ? { result: await failed(context, error), report: error.report }
      : { result: await failed(context, error) };
  }
}

function stepSummary(context: CommandContext, step: Step, check: MachineCheck | undefined): string {
  if (step.step === "install") return `${step.platform} ${step.version}`;
  return step.step === "machine" && check !== undefined
    ? machineOf(context, check.report).summary
    : "";
}

function renderSteps(
  context: CommandContext,
  { steps, tools = [], scope = "user" }: AsReport,
  check: MachineCheck | undefined,
): string {
  const width = Math.max(TOOL_ID_WIDTH, ...steps.map(({ step }) => step.length));
  const lines = steps.map((entry) => {
    const { outcome, reason, step } = entry;
    const words = [stepSummary(context, entry, check), reason ?? ""]
      .filter((text) => text !== "")
      .map(escapeControl);
    return [step.padEnd(width), outcome.padEnd(SKILL_STATUS_WIDTH), words.join(". ")]
      .join("  ")
      .trimEnd();
  });
  const agents = tools.length === 0 ? "" : renderReport({ scope, tools });
  const versions = platformsOf(context)
    .filter((platform) => check !== undefined && lacksVersion(check, platform))
    // why: the check is from before the installs, and each of those says itself how it ended.
    .filter((platform) => !steps.some((step) => "platform" in step && step.platform === platform))
    .map((platform) => `No ${platform} version is installed: ${installCommand(platform)}\n`);
  return `${lines.join("\n")}\n${agents}${versions.join("")}`;
}

function asReport(
  context: CommandContext,
  as: Use,
  steps: readonly Step[],
  {
    agents,
    check,
  }: {
    readonly agents: Awaited<ReturnType<typeof agentStep>>;
    readonly check: MachineCheck | undefined;
  },
): AsReport {
  return {
    as,
    steps,
    ...agents.report,
    ...(agents.report === undefined || check === undefined
      ? {}
      : { machine: machineOf(context, check.report) }),
  };
}

/** why: the copy that was run by npx prints no report of its own, so the installed one tells what became of it. */
function copySteps({ environment }: CommandContext, { installCli }: SetupFlags): Step[] {
  const how = environment.copy?.continued ?? (installCli ? "present" : undefined);
  if (how === undefined) return [];
  return [{ step: "install-cli", outcome: how === "present" ? "unchanged" : "done" }];
}

function workerSteps(
  service: StepResult,
  machine: StepResult,
  join: StepResult | undefined,
): Step[] {
  return [
    { step: "service", ...service },
    { step: "machine", ...machine },
    ...(join === undefined ? [] : [{ step: "join" as const, ...join }]),
  ];
}

function exitCodeOf({ steps }: AsReport): number {
  return steps.some(({ outcome }) => outcome === "failed") ? 1 : 0;
}

async function runAs(flags: SetupFlags, context: CommandContext): Promise<number> {
  const { environment } = context;
  if (environment.daemonHome.role === "gateway") {
    throw new UsageError("--as worker sets up this machine's worker: run simlock --local setup");
  }
  await workerAccess(context).checkConfig();
  const elsewhere = await setUpFromFlags(context, flags.installCli);
  if (elsewhere !== undefined) return elsewhere;
  const asked = await prepareJoin(context, flags);
  const service = await serviceStep(context, flags.start);
  const machine = await machineStep(context, service);
  const join = await joinStep(context, asked);
  const agents = await agentStep(context, flags);
  const installs = await installSteps(context, flags.installs, machine.check);
  const steps: Step[] = [
    ...copySteps(context, flags),
    ...workerSteps(service, machine.result, join),
    { step: "agents", ...agents.result },
    ...installs.steps,
  ];
  const report = asReport(context, "worker", steps, { agents, check: machine.check });
  environment.stdout.write(
    flags.json ? `${JSON.stringify(report)}\n` : renderSteps(context, report, machine.check),
  );
  if (!flags.json && flags.start === "login" && service.outcome === "done") lingerHint(context);
  return installs.stopped ? INTERRUPTED_EXIT_CODE : exitCodeOf(report);
}

/** why: both are asked in one look, and either can be the one that does not answer. */
const EITHER_SILENT =
  "The worker or the gateway had not answered when the wait for them ended. If simlock --gateway daemon status does not answer, read simlock --gateway daemon logs; otherwise check the worker.";
const EITHER_SLOW = "The worker or the gateway has not answered yet.";

/** why: a worker in use ends the command here, before anything changed, unless the join and the service it has are the ones asked for. */
async function prepareOwnJoin(
  own: OwnJoin,
  before: GatewayAddress | undefined,
  start: SetupFlags["start"],
): Promise<OwnJoin> {
  const { worker } = own;
  const busy = await readBusy(worker);
  if (busy === undefined) return own;
  if (!mayStay(own, before)) throw new ServiceFailedError(busyJoin(busy));
  if (start !== undefined) {
    const plan = await readPlan(worker);
    if (plan.start !== "boot" && !isAsAsked(plan, start)) {
      throw new ServiceFailedError(busyMessage(busy));
    }
  }
  return own;
}

/** why: a start before login comes before one at login, and to take it away needs a password nobody asked for. */
async function ownServiceStep(
  worker: CommandContext,
  start: SetupFlags["start"],
): Promise<StepResult> {
  try {
    if (start !== undefined && (await readPlan(worker)).start === "boot") {
      return { outcome: "unchanged", reason: "The worker starts before login already" };
    }
    return await serviceStep(worker, start);
  } catch (error: unknown) {
    return failed(worker, error);
  }
}

async function ownWorkerSteps(
  own: OwnJoin,
  start: SetupFlags["start"],
  running: RunningGateway | undefined,
): Promise<{ readonly steps: readonly Step[]; readonly check: MachineCheck | undefined }> {
  const { worker } = own;
  const service = await ownServiceStep(worker, start);
  const machine = await machineStep(worker, service);
  const join =
    running === undefined
      ? GATEWAY_DOWN
      : await ownJoinStep(own, running).catch((error: unknown) => failed(worker, error));
  return { steps: workerSteps(service, machine.result, join), check: machine.check };
}

async function ownJoinStep(own: OwnJoin, running: RunningGateway): Promise<StepResult> {
  const { present, worker } = own;
  const plan = await lookAtDaemon(
    worker,
    () => EITHER_SILENT,
    (now) => planOwnJoin(own, running, now.environment.waitsEnd),
    () => EITHER_SLOW,
  );
  let at = running.url;
  return joinThrough(worker, present, {
    connected: () => `Connected to this machine's gateway at ${shownAddress(at)}.`,
    work: async (change, say) => {
      const { answer, outcome } = await joinOwnGateway(own, change, running.url, plan, {
        say,
        onSlow: (awaited) => noticeTo(worker.environment)(`Waiting up to 60 s for ${awaited}`),
      });
      at = answer.url;
      return outcome;
    },
  });
}

/** why: the last step but the installs, which end in a report however they end, so nothing after it can lose a secret that is shown once. */
async function tokenSteps(
  gateway: CommandContext,
  flags: GatewayFlags,
  url: string | undefined,
): Promise<{ readonly steps: readonly Step[]; readonly made: Partial<AsReport> }> {
  const asked = askedTokens(flags);
  const made: { operatorToken?: NewToken; joinToken?: NewToken } = {};
  const steps: Step[] = [];
  const answers = url === undefined ? [] : await makeTokens(gateway, asked);
  for (const [index, { role }] of asked.entries()) {
    const step = role === "operator" ? "operator-token" : "join-token";
    const answer = answers[index];
    if (answer === undefined) steps.push({ step, ...GATEWAY_DOWN });
    else if ("error" in answer) steps.push({ step, ...(await failed(gateway, answer.error)) });
    else {
      steps.push({ step, outcome: "done" });
      made[role === "operator" ? "operatorToken" : "joinToken"] = answer;
    }
  }
  return { steps, made };
}

async function gatewaySteps(
  gateway: CommandContext,
  before: GatewayAddress | undefined,
  flags: SetupFlags,
): Promise<{ readonly steps: readonly Step[]; readonly running: RunningGateway | undefined }> {
  let restarted = false;
  const service = await gatewayServiceStep(gateway, flags.start, () => {
    restarted = true;
  }).catch((error: unknown) => failed(gateway, error));
  const steps: Step[] = [{ step: "gateway-service", ...service }];
  let running: RunningGateway | undefined;
  try {
    const settle = flags.as === "gateway+worker";
    running = await runGateway(gateway, before, { restarted, settle });
    steps.push({ step: "gateway", ...running.result });
  } catch (error: unknown) {
    steps.push({ step: "gateway", ...(await failed(gateway, error)) });
  }
  const { publicUrl } = flags.gateway;
  if (publicUrl !== undefined) {
    const result = running === undefined ? GATEWAY_DOWN : await checkPublicUrl(gateway, publicUrl);
    steps.push({ step: "public-url", ...result });
  }
  return { steps, running };
}

/** why: `undefined` for a gateway alone, which leaves the worker beside it as it is. */
async function ownJoinOf(
  context: CommandContext,
  gateway: CommandContext,
  before: GatewayAddress | undefined,
  { as, label, start }: SetupFlags,
): Promise<OwnJoin | undefined> {
  if (as !== "gateway+worker") return undefined;
  const worker = await contextOf(context, "worker");
  await workerAccess(worker).checkConfig();
  const own = await lookAtDaemon(
    worker,
    () => EITHER_SILENT,
    (now) => {
      const { waitsEnd } = now.environment;
      const asked = waitsEnd === undefined ? gateway : waitingUntil(gateway, waitsEnd);
      return readOwnJoin(now, asked, before, label);
    },
    () => EITHER_SLOW,
  );
  // why: a later step has a stop of its own.
  return prepareOwnJoin({ ...own, worker, gateway }, before, start);
}

async function runAsGateway(as: Use, flags: SetupFlags, context: CommandContext): Promise<number> {
  const gateway = await contextOf(context, "gateway");
  await gatewayAccess(gateway).checkConfig();
  const elsewhere = await setUpFromFlags(context, flags.installCli);
  if (elsewhere !== undefined) return elsewhere;
  // why: before any change, so a gateway of another release ends the command here.
  const before = await lookAtGateway(gateway);
  const own = await ownJoinOf(context, gateway, before, flags);
  const { running, steps: gatewayDone } = await gatewaySteps(gateway, before, flags);
  const url = running?.url;
  const { check, steps: workerDone } =
    own === undefined
      ? { check: undefined, steps: [] }
      : await ownWorkerSteps(own, flags.start, running);
  const agents = await agentStep(context, flags);
  const tokens = await tokenSteps(gateway, flags.gateway, url);
  const installs = await installSteps(own?.worker ?? context, flags.installs, check);
  const steps: Step[] = [
    ...copySteps(context, flags),
    ...gatewayDone,
    ...workerDone,
    { step: "agents", ...agents.result },
    ...tokens.steps,
    ...installs.steps,
  ];
  const report = { ...asReport(context, as, steps, { agents, check }), ...tokens.made };
  printAsGateway(context, { flags, report, check, url });
  if (!flags.json && didInstall(flags, gatewayDone)) lingerHint(gateway);
  return installs.stopped ? INTERRUPTED_EXIT_CODE : exitCodeOf(report);
}

function didInstall({ start }: SetupFlags, steps: readonly Step[]): boolean {
  return (
    start === "login" &&
    steps.some(({ outcome, step }) => step === "gateway-service" && outcome === "done")
  );
}

/** why: with `--json` stdout is the report alone, so the proxy example is a notice. */
function printAsGateway(
  context: CommandContext,
  {
    check,
    flags,
    report,
    url,
  }: {
    readonly flags: SetupFlags;
    readonly report: AsReport;
    readonly check: MachineCheck | undefined;
    readonly url: string | undefined;
  },
): void {
  const { stdout } = context.environment;
  const { publicUrl } = flags.gateway;
  const unanswered = report.steps.some(
    ({ outcome, step }) => step === "public-url" && outcome === "failed",
  );
  const example =
    publicUrl !== undefined && url !== undefined && unanswered
      ? proxyExample(publicUrl, url).join("\n")
      : undefined;
  if (flags.json) {
    stdout.write(`${JSON.stringify(report)}\n`);
    if (example !== undefined) noticeTo(context.environment)(example);
    return;
  }
  stdout.write(renderSteps(context, report, check));
  stdout.write(renderNewTokens(context, report, { publicUrl, url }));
  if (example !== undefined) stdout.write(`\n${example}\n`);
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
  if (flags.as === "worker") return runAs(flags, context);
  if (flags.as !== undefined) return runAsGateway(flags.as, flags, context);
  const { terminal } = environment;
  // why: `--gateway` names one daemon, and the wizard asks which ones there shall be, so with it setup stays what it was.
  if (argv.length === 0 && terminal?.isInteractive() === true && context.daemonFlag !== "gateway") {
    const worker = await contextOf(context, "worker");
    await workerAccess(worker).checkConfig();
    const elsewhere = await setUpFromNpx(context, terminal);
    if (elsewhere !== undefined) return elsewhere;
    const { runWizard } = await import("../setup-wizard.js");
    return runWizard(worker, terminal, { opening: environment.copy?.continued === undefined });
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
      mcpCommand: await mcpCommand(environment),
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

export { run, stdinReader };
