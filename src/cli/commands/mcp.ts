// why: the MCP server and its SDK are the heaviest thing the CLI can run, so they load only
// here, and only once the flags are through.
import { UsageError } from "../errors.js";
import { isHelp } from "../args.js";
import { checkedFarm } from "../connect.js";
import type { CommandContext } from "../tree.js";
import type { McpStdioLauncher } from "../types.js";

async function loadDefaultMcpStdio(): Promise<McpStdioLauncher> {
  return (await import("../../mcp/main.js")).runMcpStdio;
}

async function run(
  argv: readonly string[],
  { environment, daemonFlag }: CommandContext,
): Promise<number> {
  if (argv.length === 1 && isHelp(argv[0])) {
    environment.stdout.write("Usage: simlock mcp\n");
    return 0;
  }
  if (argv.length > 0) throw new UsageError("mcp accepts no arguments");
  const runMcpStdio =
    environment.runMcpStdio ?? (await (environment.loadMcpStdio ?? loadDefaultMcpStdio)());
  const remote =
    environment.remote === undefined ? undefined : await checkedFarm(environment.remote);
  await runMcpStdio({
    daemonFlag,
    requesterId: environment.mcpRequesterId,
    workerEnv: environment.copy?.workerEnv,
    ...(remote === undefined ? {} : { remote }),
  });
  return 0;
}

// why: its stdin is the MCP protocol.
function stdinReader(): string {
  return "simlock mcp";
}

export { run, stdinReader };
