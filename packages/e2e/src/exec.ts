export interface ExecOptions {
  readonly stdin?: string | undefined;
}

export interface ExecOutput {
  readonly stdout: string;
  readonly stderr: string;
}

export interface DeviceCommandFields {
  readonly exitCode?: number | undefined;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
  readonly code?: string | undefined;
  readonly farmMessage?: string | undefined;
}

export class DeviceCommandError extends Error {
  declare readonly exitCode: number | undefined;
  declare readonly stdout: string | undefined;
  declare readonly stderr: string | undefined;
  declare readonly code: string | undefined;
  declare readonly farmMessage: string | undefined;

  constructor(message: string, fields: DeviceCommandFields = {}, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    // why: the runner prints an error's enumerable fields and causes, and the farm's text quotes every argument; these stay off both.
    for (const name of ["exitCode", "stdout", "stderr", "code", "farmMessage"] as const) {
      Object.defineProperty(this, name, { value: fields[name], enumerable: false });
    }
  }
}

export type Exec = (args: readonly string[], options?: ExecOptions) => Promise<ExecOutput>;

interface Target {
  readonly url: string;
  readonly token: string;
  readonly leaseId: string;
  readonly tool: "simctl" | "adb";
  readonly signal: AbortSignal;
}

interface Message {
  readonly event: string;
  readonly data: string;
}

function parseMessage(block: string): Message | undefined {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice("event:".length).trim();
    else if (line.startsWith("data:")) data.push(line.slice("data:".length).trim());
  }
  return data.length === 0 ? undefined : { event, data: data.join("\n") };
}

async function* messages(body: ReadableStream<Uint8Array>): AsyncGenerator<Message> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    for (let end = pending.indexOf("\n\n"); end !== -1; end = pending.indexOf("\n\n")) {
      const message = parseMessage(pending.slice(0, end));
      pending = pending.slice(end + 2);
      if (message !== undefined) yield message;
    }
  }
}

const LINE_LIMIT = 300;

function lastLine(...texts: string[]): string | undefined {
  for (const text of texts) {
    const line = text
      .split("\n")
      .map((part) => part.trim())
      .findLast((part) => part !== "");
    if (line !== undefined) return line.slice(0, LINE_LIMIT);
  }
  return undefined;
}

async function refusal(response: Response, command: string): Promise<DeviceCommandError> {
  try {
    const { error } = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    if (typeof error?.code === "string") {
      return new DeviceCommandError(`${command} failed: ${error.code}`, {
        code: error.code,
        farmMessage: typeof error.message === "string" ? error.message : undefined,
      });
    }
  } catch {
    // why: an answer that is not the farm's JSON error (a proxy's page) is named by its status below.
  }
  return new DeviceCommandError(`${command} failed: the farm answered ${String(response.status)}`);
}

interface Data {
  readonly chunk?: string;
  readonly stream?: string;
  readonly exitCode?: number;
  readonly error?: { readonly code: string; readonly message: string };
}

function finish(data: Data, command: string, output: { stdout: string; stderr: string }): never {
  const line = lastLine(output.stderr, output.stdout);
  throw new DeviceCommandError(
    `${command} exited ${String(data.exitCode)}${line === undefined ? "" : `: ${line}`}`,
    { exitCode: data.exitCode, ...output },
  );
}

function farmFailure(data: Data, command: string): DeviceCommandError | undefined {
  if (data.error === undefined) return undefined;
  return new DeviceCommandError(`${command} failed: ${data.error.code}`, {
    code: data.error.code,
    farmMessage: data.error.message,
  });
}

async function readOutput(body: ReadableStream<Uint8Array>, command: string): Promise<ExecOutput> {
  const output = { stdout: "", stderr: "" };
  for await (const message of messages(body)) {
    const data = JSON.parse(message.data) as Data;
    if (message.event === "output") {
      output[data.stream === "stderr" ? "stderr" : "stdout"] += data.chunk;
    } else if (message.event === "exit") {
      if (data.exitCode === 0) return output;
      finish(data, command, output);
    } else if (message.event === "error") {
      const failure = farmFailure(data, command);
      if (failure !== undefined) throw failure;
    }
  }
  throw new DeviceCommandError(`${command} failed: the connection closed before the command ended`);
}

// why: the lease's daemon address and agent-device's errors quote the url they were given, so both take this base too; fetch refuses a url with credentials and quotes the raw url in its message, which the runner prints with the cause; the request goes to the parsed url without its username and password, so fetch never sees them and the error stays the cause unchanged (ECONNREFUSED in its chain).
export function requestBase(url: string): string {
  const parsed = new URL(url.trim());
  const path = parsed.pathname;
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return `${parsed.origin}${path.slice(0, end)}`;
}

async function send(
  on: Target,
  args: readonly string[],
  options: ExecOptions | undefined,
  command: string,
): Promise<Response> {
  try {
    return await fetch(`${requestBase(on.url)}/v1/leases/${on.leaseId}/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${on.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        tool: on.tool,
        args,
        ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
      }),
      signal: on.signal,
    });
  } catch (error) {
    throw new DeviceCommandError(`${command} failed: could not reach the farm`, {}, error);
  }
}

export function createExec(on: Target): Exec {
  return async (args, options) => {
    if (args.length === 0) throw new DeviceCommandError("exec needs a command");
    const command = `${on.tool} ${args[0]}`;
    const response = await send(on, args, options, command);
    if (!response.ok || response.body === null) throw await refusal(response, command);
    if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      throw new DeviceCommandError(
        `${command} failed: the farm answered ${String(response.status)}`,
      );
    }
    try {
      return await readOutput(response.body, command);
    } catch (error) {
      if (error instanceof DeviceCommandError) throw error;
      throw new DeviceCommandError(
        `${command} failed: the connection closed before the command ended`,
      );
    }
  };
}
