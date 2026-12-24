import { join } from "node:path";

import {
  isMissingPathError,
  type Filesystem,
  type PathDetails,
} from "../ports/filesystem/index.js";
import { ProcessSpawnError, type ProcessRunner } from "../ports/process/index.js";
import { renderSkill } from "./skill.js";

const AGENT_TOOLS = {
  "claude-code": {
    name: "Claude Code",
    bin: "claude",
    presence: ".claude",
    skills: ".claude/skills",
    // why: the files `claude mcp add` writes, for each of its scopes.
    mcpConfig: { user: ".claude.json", project: ".mcp.json" },
    holdsMcp: holdsClaudeServer,
  },
  codex: {
    name: "Codex",
    bin: "codex",
    presence: ".codex",
    skills: ".agents/skills",
    mcpConfig: { user: "config.toml", project: undefined },
    holdsMcp: (text: string) => /^\s*\[mcp_servers\.(simlock|"simlock")\]/m.test(text),
  },
} as const;

function holdsClaudeServer(text: string): boolean {
  try {
    const { mcpServers } = JSON.parse(text) as { readonly mcpServers?: { simlock?: unknown } };
    // why: `null` there is no server.
    return typeof mcpServers?.simlock === "object" && mcpServers.simlock !== null;
  } catch {
    return false;
  }
}

export type AgentTool = keyof typeof AGENT_TOOLS;
export type SetupScope = "user" | "project";

const SCOPE_PROMPT = "Install only for this project (not every project)? [y/N] ";
const MCP_PROMPTS: Readonly<Record<AgentTool, string>> = {
  "claude-code": "Also connect Simlock's MCP server to Claude Code? [y/N] ",
  codex:
    "Also connect Simlock's MCP server to Codex? Codex counts it as a second agent beside the CLI. [y/N] ",
};
const SIMLOCK_DIRECTORY = "simlock";
const SKILL_FILE = "SKILL.md";

export interface SetupToolReport {
  readonly tool: AgentTool;
  readonly mcp?: {
    readonly status: "connected" | "already" | "failed" | "skipped";
    readonly reason?: string;
  };
  readonly skill: {
    /** why: `unchanged` only under `keepCurrent`. */
    readonly status: "wrote" | "replaced" | "skipped" | "unchanged";
    readonly path: string;
  };
}

export type ToolOutcome =
  | { readonly outcome: "exited"; readonly code: number; readonly stderr: string }
  | { readonly outcome: "not-found" }
  | { readonly outcome: "timed-out" };

export type RunTool = (
  bin: string,
  args: readonly string[],
  options: { readonly cwd: string },
) => Promise<ToolOutcome>;

const TOOL_TIMEOUT_MS = 30_000;
const MAX_REASON_LENGTH = 200;

export function toolRunner(runner: ProcessRunner): RunTool {
  return async (bin, args, { cwd }) => {
    try {
      const result = await runner.run(bin, args, { timeoutMs: TOOL_TIMEOUT_MS, cwd });
      if (result.code === null) return { outcome: "timed-out" };
      return { outcome: "exited", code: result.code, stderr: result.stderr };
    } catch (error: unknown) {
      if (error instanceof ProcessSpawnError) return { outcome: "not-found" };
      throw error;
    }
  };
}

export class SetupRefusedError extends Error {
  constructor(readonly path: string) {
    super(
      `Refusing to install: ${path} exists and is not a directory. Nothing was written. Move it aside and run setup again.`,
    );
    this.name = "SetupRefusedError";
  }
}

export class SetupMcpFailedError extends Error {
  constructor(readonly report: SetupReport) {
    super(
      report.tools
        .filter(({ mcp }) => mcp?.status === "failed")
        .map(({ tool, mcp }) => `MCP not connected for ${tool}: ${mcp?.reason}`)
        .join("; "),
    );
    this.name = "SetupMcpFailedError";
  }
}

export interface SetupReport {
  readonly scope: SetupScope;
  readonly tools: readonly SetupToolReport[];
}

export interface AgentToolPlaces {
  readonly filesystem: Filesystem;
  readonly homeDirectory: string;
  readonly workingDirectory: string;
  readonly codexHome?: string | undefined;
}

export interface SetupAgentToolsOptions extends AgentToolPlaces {
  readonly scope?: SetupScope | undefined;
  readonly confirm: (question: string) => Promise<boolean>;
  readonly interactive: boolean;
  readonly runTool: RunTool;
  /** why: what a person's own MCP entry starts: a path where the name `simlock` reaches another copy. A project's entry is shared, and a path of one machine breaks it on every other. */
  readonly mcpCommand?: string;
  readonly mcp?: boolean | undefined;
  readonly tool?: AgentTool | undefined;
  /** why: leaves a skill and a connection that are already right as they are, and says so, so a second run changes nothing. */
  readonly keepCurrent?: boolean;
}

export const AGENT_TOOL_IDS = Object.keys(AGENT_TOOLS) as readonly AgentTool[];

export function agentToolName(tool: AgentTool): string {
  return AGENT_TOOLS[tool].name;
}

export async function setupAgentTools(options: SetupAgentToolsOptions): Promise<SetupReport> {
  const scope =
    options.scope ??
    (options.interactive && (await options.confirm(SCOPE_PROMPT)) ? "project" : "user");
  const report = await inspectTools(options, scope);
  const wantsMcp = await askMcp(options, scope, report);

  const skill = renderSkill();
  for (const { skill: entry } of report) {
    if (entry.status === "wrote" || entry.status === "replaced") {
      await installSkill(options.filesystem, entry.path, skill);
    }
  }
  const tools: SetupToolReport[] = [];
  for (const entry of report) {
    const mcp = wantsMcp.has(entry.tool)
      ? await connectTool(options, entry.tool, scope)
      : undefined;
    tools.push(mcp === undefined ? entry : { ...entry, mcp });
  }
  const result: SetupReport = { scope, tools };
  if (tools.some(({ mcp }) => mcp?.status === "failed")) throw new SetupMcpFailedError(result);
  return result;
}

export interface AgentToolHere {
  readonly tool: AgentTool;
  /** why: whether the tool is in use here, which is when `setup` installs for it without being told to. */
  readonly found: boolean;
  readonly skill: boolean;
  readonly mcp: boolean;
}

/** why: what is there before anything is asked, so each question can start from the present answer. */
export async function agentToolsHere(
  places: AgentToolPlaces,
  scope: SetupScope,
): Promise<readonly AgentToolHere[]> {
  const tools: AgentToolHere[] = [];
  for (const tool of AGENT_TOOL_IDS) {
    tools.push({
      tool,
      found: await isDirectory(places.filesystem, presenceOf(places, tool, scope)),
      skill: await places.filesystem.exists(join(skillPathOf(places, tool, scope), SKILL_FILE)),
      mcp: await isConnected(places, tool, scope),
    });
  }
  return tools;
}

function baseOf(places: AgentToolPlaces, scope: SetupScope): string {
  return scope === "user" ? places.homeDirectory : places.workingDirectory;
}

function skillPathOf(places: AgentToolPlaces, tool: AgentTool, scope: SetupScope): string {
  return join(baseOf(places, scope), AGENT_TOOLS[tool].skills, SIMLOCK_DIRECTORY);
}

function presenceOf(places: AgentToolPlaces, tool: AgentTool, scope: SetupScope): string {
  return tool === "codex" && scope === "user" && places.codexHome !== undefined
    ? places.codexHome
    : join(baseOf(places, scope), AGENT_TOOLS[tool].presence);
}

/** why: a file that is not there or cannot be read counts as not connected, and the tool's own command then decides. */
async function isConnected(
  places: AgentToolPlaces,
  tool: AgentTool,
  scope: SetupScope,
): Promise<boolean> {
  const { holdsMcp, mcpConfig } = AGENT_TOOLS[tool];
  const file = mcpConfig[scope];
  if (file === undefined) return false;
  const folder = tool === "codex" ? presenceOf(places, tool, scope) : baseOf(places, scope);
  try {
    return holdsMcp(await places.filesystem.readFile(join(folder, file)));
  } catch {
    return false;
  }
}

async function connectTool(
  options: SetupAgentToolsOptions,
  tool: AgentTool,
  scope: SetupScope,
): Promise<McpResult> {
  if (options.keepCurrent === true && (await isConnected(options, tool, scope))) {
    return { status: "already" };
  }
  return connectMcp(options, tool, scope);
}

async function inspectTools(
  options: SetupAgentToolsOptions,
  scope: SetupScope,
): Promise<SetupToolReport[]> {
  const { filesystem, tool } = options;
  const report: SetupToolReport[] = [];
  for (const id of tool === undefined ? AGENT_TOOL_IDS : [tool]) {
    const path = skillPathOf(options, id, scope);
    const install =
      tool !== undefined || (await isDirectory(filesystem, presenceOf(options, id, scope)));
    const status = install ? await installStatus(filesystem, path) : "skipped";
    const kept =
      options.keepCurrent === true && status === "replaced" && (await isCurrent(filesystem, path));
    report.push({ tool: id, skill: { status: kept ? "unchanged" : status, path } });
  }
  return report;
}

async function askMcp(
  options: SetupAgentToolsOptions,
  scope: SetupScope,
  report: readonly SetupToolReport[],
): Promise<Set<AgentTool>> {
  const wantsMcp = new Set<AgentTool>();
  for (const { tool, skill } of report) {
    if (skill.status !== "skipped" && (await wantsMcpFor(options, scope, tool))) {
      wantsMcp.add(tool);
    }
  }
  return wantsMcp;
}

async function wantsMcpFor(
  options: SetupAgentToolsOptions,
  scope: SetupScope,
  tool: AgentTool,
): Promise<boolean> {
  if (options.mcp !== undefined) return options.mcp;
  if (!options.interactive || (tool === "codex" && scope === "project")) return false;
  return options.confirm(MCP_PROMPTS[tool]);
}

type McpResult = NonNullable<SetupToolReport["mcp"]>;

async function connectMcp(
  { mcpCommand = "simlock", runTool, workingDirectory: cwd }: SetupAgentToolsOptions,
  tool: AgentTool,
  scope: SetupScope,
): Promise<McpResult> {
  if (tool === "codex" && scope === "project") {
    return { status: "skipped", reason: "codex mcp add has no project scope" };
  }
  const { bin } = AGENT_TOOLS[tool];
  const args =
    tool === "claude-code"
      ? [
          "mcp",
          "add",
          "-s",
          scope,
          "simlock",
          "--",
          scope === "user" ? mcpCommand : "simlock",
          "mcp",
        ]
      : ["mcp", "add", "simlock", "--", mcpCommand, "mcp"];
  return mcpResult(tool, bin, await runTool(bin, args, { cwd }));
}

function mcpResult(tool: AgentTool, bin: string, outcome: ToolOutcome): McpResult {
  if (outcome.outcome === "not-found") return { status: "skipped", reason: `${bin} not found` };
  if (outcome.outcome === "timed-out") {
    return { status: "failed", reason: "timed out after 30 s" };
  }
  if (outcome.code === 0) return { status: "connected" };
  if (tool === "claude-code" && outcome.stderr.includes("already exists in")) {
    return { status: "already" };
  }
  return { status: "failed", reason: firstLine(outcome.stderr) };
}

function firstLine(text: string): string {
  return (text.split("\n")[0] ?? "").slice(0, MAX_REASON_LENGTH);
}

async function isDirectory(filesystem: Filesystem, path: string): Promise<boolean> {
  if (!(await filesystem.exists(path))) return false;
  return (await filesystem.stat(path)).kind === "directory";
}

async function installSkill(
  filesystem: Filesystem,
  directory: string,
  skill: string,
): Promise<void> {
  await filesystem.mkdirp(directory);
  const skillPath = join(directory, SKILL_FILE);
  if ((await lstatKind(filesystem, skillPath)) !== "file") await filesystem.rm(skillPath);
  await filesystem.writeFileAtomic(skillPath, skill);
  for (const name of await filesystem.readdir(directory)) {
    if (name !== SKILL_FILE) await filesystem.rm(join(directory, name));
  }
}

async function isCurrent(filesystem: Filesystem, directory: string): Promise<boolean> {
  const names = await filesystem.readdir(directory);
  if (names.length !== 1 || names[0] !== SKILL_FILE) return false;
  const path = join(directory, SKILL_FILE);
  if ((await lstatKind(filesystem, path)) !== "file") return false;
  // why: one that cannot be read is replaced, which needs only its folder.
  return (await filesystem.readFile(path).catch(() => undefined)) === renderSkill();
}

async function lstatKind(
  filesystem: Filesystem,
  path: string,
): Promise<PathDetails["kind"] | undefined> {
  try {
    return (await filesystem.lstat(path)).kind;
  } catch (error: unknown) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

async function installStatus(filesystem: Filesystem, path: string): Promise<"wrote" | "replaced"> {
  const kind = await lstatKind(filesystem, path);
  if (kind === undefined) return "wrote";
  if (kind !== "directory") throw new SetupRefusedError(path);
  return "replaced";
}
