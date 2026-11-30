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

export function createExec(on: Target): Exec {
  return async (args, options) => {
    const response = await fetch(`${on.url}/v1/leases/${on.leaseId}/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${on.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        tool: on.tool,
        args,
        ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
      }),
      signal: on.signal,
    });
    let stdout = "";
    let stderr = "";
    for await (const message of messages(response.body!)) {
      const data = JSON.parse(message.data) as { chunk?: string; stream?: string };
      if (message.event === "output") {
        if (data.stream === "stderr") stderr += data.chunk;
        else stdout += data.chunk;
      }
    }
    return { stdout, stderr };
  };
}
