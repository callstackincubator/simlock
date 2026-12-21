import { waitingRequestSchema } from "../../contract/index.js";
import { connectDaemonClient } from "../connect.js";
import { commandArgs, UsageError, writeResult } from "../args.js";
import type { CommandContext } from "../tree.js";
import { formatWaitingRequests } from "../waiting-requests.js";

async function run(
  argv: readonly string[],
  { environment, token }: CommandContext,
): Promise<number> {
  const values = commandArgs(argv, {
    devices: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    leases: { type: "boolean" },
    requests: { type: "boolean" },
    rules: { type: "boolean" },
  });
  if (values.help) {
    environment.stdout.write("Usage: simlock list [--devices|--leases|--rules|--requests]\n");
    return 0;
  }
  if ([values.devices, values.leases, values.rules, values.requests].filter(Boolean).length > 1)
    throw new UsageError("list accepts only one of --devices, --leases, --rules, or --requests");
  const client = await connectDaemonClient(environment, token);
  try {
    if (values.requests) {
      const requests = waitingRequestSchema.array().parse(await client.list({ kind: "requests" }));
      const names = requests.some((request) => request.workers !== undefined)
        ? new Map((await client.listWorkers()).workers.map((worker) => [worker.id, worker.label]))
        : new Map<string, string | undefined>();
      environment.stdout.write(
        `${formatWaitingRequests(requests, environment.clock.now(), names)}\n`,
      );
      return 0;
    }
    const kind = values.leases ? "leases" : values.rules ? "rules" : "devices";
    writeResult((value) => environment.stdout.write(value), await client.list({ kind }));
    return 0;
  } finally {
    await client.close();
  }
}

export { run };
