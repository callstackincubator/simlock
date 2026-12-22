import type { SimlockAdminClient } from "../../admin/index.js";
import { connectDaemonClient } from "../connect.js";
import { escapeControl as esc } from "../escape.js";
import { commandArgs, subcommandOrUsage, UsageError, withHelpHint } from "../args.js";
import type { CommandContext } from "../tree.js";

const DEVICE_USAGE =
  "Usage: simlock device add --platform <ios|android> [--tags <a,b>] <id> [--json]\n" +
  "       simlock device tag <id> [<a,b>] [--json]\n" +
  "       simlock device remove <id> [--json]\n" +
  "       simlock device attached [--json]\n" +
  "       simlock device allow-camera [--json]\n";

// why: macOS keeps its dialog up until someone answers, and the person may have to walk to the Mac.
const CAMERA_ANSWER_LIMIT_MS = 5 * 60_000;

async function run(argv: readonly string[], context: CommandContext): Promise<number> {
  const { environment, token } = context;
  const parsedSubcommand = subcommandOrUsage(argv, context.path, environment.stdout, DEVICE_USAGE);
  if (parsedSubcommand === 0) return 0;
  const { command, flagArgs } = parsedSubcommand;
  if (command === "attached") return await runAttached(flagArgs, context);
  if (command === "allow-camera") return await runAllowCamera(flagArgs, context);
  if (command !== "add" && command !== "remove" && command !== "tag") {
    throw new UsageError(withHelpHint(`Unknown device command: ${String(command)}`));
  }
  const parsed = parseDeviceArgs(command, flagArgs);
  if (parsed === "help") {
    environment.stdout.write(DEVICE_USAGE);
    return 0;
  }
  const client = await connectDaemonClient(environment, token);
  try {
    const { line, result } =
      command === "tag"
        ? await tagDevice(client, parsed.id, parsed.tags ?? [])
        : parsed.platform === undefined
          ? await removeDevice(client, parsed.id)
          : await addDevice(client, parsed.id, parsed.platform, parsed.tags);
    environment.stdout.write(`${parsed.json ? JSON.stringify(result) : line}\n`);
    return 0;
  } finally {
    await client.close();
  }
}

async function runAttached(
  flagArgs: readonly string[],
  { environment, token }: CommandContext,
): Promise<number> {
  const values = commandArgs(flagArgs, {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
  });
  if (values.help) {
    environment.stdout.write(DEVICE_USAGE);
    return 0;
  }
  if (values.positionals.length > 0) {
    throw new UsageError(withHelpHint("device attached takes no <id>"));
  }
  const client = await connectDaemonClient(environment, token);
  try {
    const result = await client.listAttachedPhones();
    environment.stdout.write(
      values.json === true ? `${JSON.stringify(result)}\n` : describeAttached(result),
    );
    return 0;
  } finally {
    await client.close();
  }
}

// why: asks on this Mac and needs no daemon: the permission is the capture program's own, and macOS
// shows its dialog on this Mac's screen only.
async function runAllowCamera(
  flagArgs: readonly string[],
  { environment }: CommandContext,
): Promise<number> {
  const values = commandArgs(flagArgs, {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
  });
  if (values.help) {
    environment.stdout.write(DEVICE_USAGE);
    return 0;
  }
  if (values.positionals.length > 0) {
    throw new UsageError(withHelpHint("device allow-camera takes no <id>"));
  }
  const askCamera = await cameraAsker(environment);
  if (values.json !== true) {
    environment.stdout.write(
      "Asking for the Camera permission: answer the dialog on this Mac's screen.\n",
    );
  }
  const camera = await askCamera();
  if (camera !== "authorized") {
    throw await noCamera(
      CAMERA_REFUSALS.get(camera) ??
        "Nobody answered the Camera dialog. Run the command again at the Mac.",
    );
  }
  environment.stdout.write(
    values.json === true ? `${JSON.stringify({ camera })}\n` : "Camera permission: allowed\n",
  );
  return 0;
}

async function cameraAsker(
  environment: CommandContext["environment"],
): Promise<() => Promise<string>> {
  const { filesystem, processRunner, usbCaptureProgram: program } = environment;
  const installed = program !== undefined && (await filesystem.exists(program));
  if (processRunner === undefined || !installed) {
    throw await noCamera(
      "This install has no simlock-usb-capture, the program that streams an iPhone over USB. It is built on macOS only.",
    );
  }
  return async () => {
    const { code, stdout } = await processRunner.run(program, ["--camera-ask"], {
      timeoutMs: CAMERA_ANSWER_LIMIT_MS,
    });
    return code === 0 ? stdout.trim() : "";
  };
}

const CAMERA_REFUSALS: ReadonlyMap<string, string> = new Map([
  [
    "denied",
    "The Camera permission is off for simlock-usb-capture. Turn it on in System Settings > Privacy & Security > Camera.",
  ],
  [
    "not-determined",
    "macOS showed no Camera dialog. Run the command in a terminal on the Mac itself, logged in to its desktop.",
  ],
  ["restricted", "A policy on this Mac forbids the Camera permission. Ask whoever manages it."],
]);

async function noCamera(message: string): Promise<Error> {
  const { SimlockError } = await import("../../contract/errors/index.js");
  return new SimlockError("CAPABILITY_MISSING", "domain", message, { capabilities: ["camera"] });
}

function describeAttached(result: {
  readonly phones: readonly { readonly id: string; readonly platform: string }[];
  readonly unreadable: readonly { readonly message: string; readonly platform: string }[];
}): string {
  const phones =
    result.phones.length === 0
      ? ["No phone without a record is plugged in."]
      : result.phones.map(({ id, platform }) => `${platform.padEnd(9)}${esc(id)}`);
  const unreadable = result.unreadable.map(
    ({ message, platform }) => `${platform}: could not list phones: ${esc(message)}`,
  );
  return `${[...phones, ...unreadable].join("\n")}\n`;
}

function parseDeviceArgs(
  command: "add" | "remove" | "tag",
  argv: readonly string[],
):
  | {
      readonly id: string;
      readonly json: boolean;
      readonly platform: "ios" | "android" | undefined;
      readonly tags: readonly string[] | undefined;
    }
  | "help" {
  const values = commandArgs(argv, {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    ...(command === "add"
      ? { platform: { type: "string" as const }, tags: { type: "string" as const } }
      : {}),
  });
  if (values.help) return "help";
  const [id, ...extra] = values.positionals;
  const json = values.json === true;
  if (command === "tag") return parseTagArgs(id, extra, json);
  if (id === undefined || extra.length > 0) {
    throw new UsageError(withHelpHint(`device ${command} takes exactly one <id>`));
  }
  if (command === "remove") return { id, json, platform: undefined, tags: undefined };
  return parseAddArgs(id, json, values);
}

function parseAddArgs(
  id: string,
  json: boolean,
  values: Readonly<Record<string, unknown>>,
): {
  readonly id: string;
  readonly json: boolean;
  readonly platform: "ios" | "android";
  readonly tags: readonly string[] | undefined;
} {
  if (values.platform !== "ios" && values.platform !== "android") {
    throw new UsageError(
      withHelpHint(
        "device add needs --platform ios or --platform android, to say which driver reads the device",
      ),
    );
  }
  return {
    id,
    json,
    platform: values.platform,
    tags: typeof values.tags === "string" ? splitTags(values.tags) : undefined,
  };
}

function parseTagArgs(id: string | undefined, extra: readonly string[], json: boolean) {
  const [names, ...surplus] = extra;
  if (id === undefined || surplus.length > 0) {
    throw new UsageError(withHelpHint("device tag takes one <id> and one list of names"));
  }
  return { id, json, platform: undefined, tags: splitTags(names ?? "") };
}

function splitTags(text: string): string[] {
  return text === "" ? [] : text.split(",");
}

async function addDevice(
  client: SimlockAdminClient,
  id: string,
  platform: "ios" | "android",
  tags: readonly string[] | undefined,
): Promise<{ readonly line: string; readonly result: unknown }> {
  const result = await client.addDevice({
    id,
    platform,
    ...(tags === undefined ? {} : { tags: [...tags] }),
  });
  return { line: describeEnrolled(result), result };
}

async function removeDevice(
  client: SimlockAdminClient,
  id: string,
): Promise<{ readonly line: string; readonly result: unknown }> {
  const result = await client.removeDevice({ id });
  return { line: describeRemoved(result), result };
}

async function tagDevice(
  client: SimlockAdminClient,
  id: string,
  tags: readonly string[],
): Promise<{ readonly line: string; readonly result: unknown }> {
  const result = await client.tagDevice({ id, tags: [...tags] });
  return { line: `${esc(result.id)}: ${describeTags(result.tags)}`, result };
}

function describeTags(tags: readonly string[]): string {
  return tags.length === 0 ? "no tags" : `tags ${tags.map(esc).join(", ")}`;
}

function describeRemoved(result: { readonly driverDeviceId: string }): string {
  return `Removed ${esc(result.driverDeviceId)}. It is no longer enrolled; nothing on the device changed.`;
}

function describeEnrolled(result: {
  readonly appCount: number;
  readonly driverDeviceId: string;
  readonly model: string;
  readonly osVersion: string;
  readonly platform: "ios" | "android";
  readonly reenrolled: boolean;
  readonly tags: readonly string[];
}): string {
  const os = `${result.platform === "ios" ? "iOS" : "Android"} ${esc(result.osVersion)}`;
  const apps = `${String(result.appCount)} user app${result.appCount === 1 ? "" : "s"}`;
  return `Enrolled ${esc(result.model)} (${os}) as ${esc(result.driverDeviceId)}${result.reenrolled ? " again" : ""}, ${apps} recorded${result.tags.length === 0 ? "" : `, ${describeTags(result.tags)}`}.`;
}

export { run };
