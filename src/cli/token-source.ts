import { resolve } from "node:path";

import { UsageError } from "./errors.js";
import type { CliEnvironment } from "./types.js";

const MAX_BYTES = 4096;
const WAITING_NOTICE_AFTER_MS = 5000;
const GROUP_OR_OTHERS_READ = 0o044;
const STDIN_PATHS = ["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"];

/** why: a flag that names where the token is, as opposed to a literal `--token`. */
export type TokenSource =
  | { readonly kind: "stdin" }
  | { readonly kind: "file"; readonly path: string };

/** why: how a person wrote the flag that names a token, so a refusal names the flag they used. */
export interface TokenFlagNames {
  readonly file: string;
  readonly stdin: string;
}

const TOKEN_FLAGS: TokenFlagNames = { file: "--token-file", stdin: "--token -" };

/**
 * why: the one place that turns `--token -` and `--token-file` into the token every command and every
 * connect path gets. `stdinReader` is how the command that reads stdin itself is called in
 * the refusal. No message here repeats what it read, nor the path: someone may have passed the
 * token where the path belongs.
 */
export async function tokenOf(
  flag: TokenSource,
  environment: CliEnvironment,
  stdinReader: string | undefined,
  names: TokenFlagNames = TOKEN_FLAGS,
): Promise<string> {
  const named = flag.kind === "stdin" ? names.stdin : names.file;
  const fromStdin = flag.kind === "stdin" || isStdin(flag.path, environment);
  if (!fromStdin) {
    const path = resolvedPath(flag.path, environment);
    const token = tokenIn(
      await announcingWait(environment, `the file ${names.file} names`, () =>
        readTokenFile(environment, path, names.file),
      ),
      `The file ${names.file} names`,
    );
    await noticeOpenMode(environment, path, names.file);
    return token;
  }
  if (stdinReader !== undefined) {
    throw new UsageError(
      `${named} cannot read the token from stdin here: \`${stdinReader}\` reads stdin itself. Pass ${names.file} with a file`,
    );
  }
  if (await environment.stdinLine.isTerminal()) {
    throw new UsageError(
      `${named} reads the token from stdin, and stdin is a terminal: pipe the token in, or pass ${names.file} with a file`,
    );
  }
  const line = await announcingWait(environment, "stdin", () =>
    environment.stdinLine.read(MAX_BYTES + 1).catch((error: unknown) => {
      throw new UsageError(`${named} cannot read the token from stdin: ${reason(error)}`);
    }),
  );
  return tokenIn(line, "The first line of stdin");
}

export function isStdin(path: string, environment: Pick<CliEnvironment, "hostPlatform">): boolean {
  return environment.hostPlatform !== "win32" && STDIN_PATHS.includes(path);
}

// why: a shell leaves `~` alone in `--token-file=~/token`, and an MCP client's configuration has no shell.
function resolvedPath(path: string, environment: CliEnvironment): string {
  const home = /^~(?=$|[/\\])/;
  return home.test(path)
    ? resolve(environment.homeDirectory, `.${path.slice(1)}`)
    : resolve(environment.workingDirectory, path);
}

// why: read as a stream and cut at the limit, never by its size: `<(op read ...)` is a pipe, whose size is 0.
async function readTokenFile(
  environment: CliEnvironment,
  path: string,
  flag: string,
): Promise<Uint8Array> {
  try {
    const reader = (await environment.filesystem.openFile(path)).read().getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (length <= MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      chunks.push(value);
      length += value.byteLength;
    }
    await reader.cancel();
    return Buffer.concat(chunks);
  } catch (error: unknown) {
    throw new UsageError(`The file ${flag} names cannot be read: ${reason(error)}`);
  }
}

function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
  const words: Readonly<Record<string, string>> = {
    EACCES: "permission denied",
    EISDIR: "it is a directory",
    ENOENT: "no such file",
    EPERM: "permission denied",
  };
  return words[code] ?? code;
}

/** why: an HTTP header takes nothing else, and its own refusal would print the token. */
export function isTokenText(text: string): boolean {
  return /^[\x21-\x7e]+$/.test(text);
}

function tokenIn(bytes: Uint8Array, source: string): string {
  if (bytes.byteLength > MAX_BYTES) throw new UsageError(`${source} is over 4 KiB`);
  // why: `trim` also drops a carriage return and a byte order mark.
  const token = Buffer.from(bytes).toString("utf8").trim();
  if (token === "") throw new UsageError(`${source} is empty; it must hold the token`);
  if (!isTokenText(token)) {
    throw new UsageError(
      `${source} must hold the token alone, as plain text on one line with no spaces`,
    );
  }
  return token;
}

async function announcingWait<T>(
  environment: CliEnvironment,
  source: string,
  read: () => Promise<T>,
): Promise<T> {
  const timer = environment.clock.setTimer(WAITING_NOTICE_AFTER_MS, () =>
    writeNotice(environment, `waiting for the token from ${source}`),
  );
  try {
    return await read();
  } finally {
    environment.clock.cancel(timer);
  }
}

// why: only a real file has a mode worth a word; a pipe of the shell's does not, and Windows has no such mode.
async function noticeOpenMode(
  environment: CliEnvironment,
  path: string,
  flag: string,
): Promise<void> {
  if (environment.hostPlatform === "win32") return;
  const { filesystem } = environment;
  const details = await filesystem
    .realpath(path)
    .then((real) => filesystem.lstat(real))
    .catch(() => undefined);
  if (details?.kind !== "file" || (details.mode & GROUP_OR_OTHERS_READ) === 0) return;
  writeNotice(
    environment,
    `the mode of the file ${flag} names (${details.mode.toString(8)}) lets other users read the token; \`chmod 600\` it`,
  );
}

function writeNotice(environment: CliEnvironment, notice: string): void {
  environment.stderr.write(`${JSON.stringify({ notice })}\n`);
}
