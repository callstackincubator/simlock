import { z } from "zod";
import { existingIosRegistry } from "../../existing-ios/index.js";
import type { CommandContext } from "../tree.js";
import { UsageError } from "../usage-error.js";

const usage = `Usage: simlock existing-ios register <UDID>
       simlock existing-ios list
       simlock existing-ios lease [name-prefix]
       simlock existing-ios release <lease-ID>
       simlock existing-ios unregister <UDID>
`;

const request = z.union([
  z.tuple([z.literal("list")]),
  z.tuple([z.literal("lease"), z.string().optional()]),
  z.tuple([z.literal("register"), z.uuid()]),
  z.tuple([z.literal("unregister"), z.uuid()]),
  z.tuple([z.literal("release"), z.uuid()]),
]);

export async function run(
  argv: readonly string[],
  { environment, url, daemonFlag }: CommandContext,
) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    environment.stdout.write(usage);
    return 0;
  }
  // why: `--local` overrides a `SIMLOCK_URL` left in the shell, and the router still hands that URL down.
  const remote = url !== undefined && daemonFlag !== "local";
  if (remote || daemonFlag === "gateway" || environment.hostPlatform !== "darwin") {
    throw new UsageError("existing-ios runs locally on macOS.");
  }
  const parsed = request.safeParse(argv);
  if (!parsed.success) throw new UsageError(usage.trimEnd());

  const { filesystem, homeDirectory: home, processRunner: runner, sqlite } = environment;
  if (runner === undefined || sqlite === undefined) {
    throw new Error("existing-ios needs a process runner and SQLite.");
  }
  const registry = await existingIosRegistry({ filesystem, home, runner, sqlite });
  try {
    const result = await execute(registry, parsed.data);
    if (result !== undefined) environment.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  } finally {
    registry.close();
  }
}

async function execute(
  registry: Awaited<ReturnType<typeof existingIosRegistry>>,
  [operation, value]: z.infer<typeof request>,
) {
  switch (operation) {
    case "list":
      return registry.list();
    case "lease":
      return registry.lease(value ?? "");
    case "register":
      return registry.register(value.toUpperCase());
    case "unregister":
      return registry.unregister(value.toUpperCase());
    case "release":
      return registry.release(value.toLowerCase());
  }
}
