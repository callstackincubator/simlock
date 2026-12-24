// why: nothing heavy is imported statically -- `--help`, an unknown command and a bad flag are
// answered without loading any component, and a `SimlockError` can only arrive from a path that
// already loaded the module that raises it, so the `../contract/index.js` lookup is a cache hit
// whenever it matters.
import { SetupInstallError } from "./setup-copy-error.js";
import { UsageError } from "./usage-error.js";
import { errorMessage, withoutFinalStop } from "../shared/error-message/index.js";

export { UsageError, withHelpHint } from "./usage-error.js";

/** why: resolved on first use -- loading a ports family for its one error class at CLI start
 * is exactly what the lazy command tree exists to avoid. A name check picks the candidate;
 * `instanceof` against the real class proves it. */
async function isSocketPathTooLong(error: unknown): Promise<boolean> {
  if (!(error instanceof Error) || error.name !== "SocketPathTooLongError") return false;
  const { SocketPathTooLongError } = await import("../ports/service/index.js");
  return error instanceof SocketPathTooLongError;
}

/** why: same lazy check as the socket path error above; `instanceof` proves what the name suggests. */
async function isServiceFailed(error: unknown): Promise<boolean> {
  if (!(error instanceof Error) || error.name !== "ServiceFailedError") return false;
  const { ServiceFailedError } = await import("../ports/service/index.js");
  return error instanceof ServiceFailedError;
}

/** why: same lazy check as above; the `instructions` module loads only when `setup` ran. */
async function isSetupError(error: unknown, name: string): Promise<boolean> {
  if (!(error instanceof Error) || error.name !== name) return false;
  const { SetupMcpFailedError, SetupRefusedError } = await import("../instructions/index.js");
  return error instanceof (name === "SetupRefusedError" ? SetupRefusedError : SetupMcpFailedError);
}

export async function writeError(
  write: (value: string) => unknown,
  error: unknown,
  hint?: string,
): Promise<void> {
  const message =
    hint === undefined ? errorMessage(error) : `${withoutFinalStop(errorMessage(error))}. ${hint}`;
  await write(`${JSON.stringify({ error: { code: await cliErrorCode(error), message } })}\n`);
}

async function cliErrorCode(error: unknown): Promise<string> {
  if (error instanceof UsageError) return "USAGE";
  if (error instanceof SetupInstallError) return "SETUP_INSTALL_FAILED";
  if (await isSocketPathTooLong(error)) return "USAGE";
  if (await isServiceFailed(error)) return "SERVICE_FAILED";
  if (await isSetupError(error, "SetupRefusedError")) return "SETUP_REFUSED";
  if (await isSetupError(error, "SetupMcpFailedError")) return "SETUP_MCP_FAILED";
  const { isSimlockError } = await import("../contract/errors/index.js");
  if (isSimlockError(error)) return error.code;
  return "INTERNAL";
}

export async function errorExitCode(error: unknown): Promise<number> {
  if (error instanceof UsageError) return 2;
  if (await isSocketPathTooLong(error)) return 2;
  if (await isSetupError(error, "SetupRefusedError")) return 2;
  const { ERROR_TABLE, isSimlockError } = await import("../contract/errors/index.js");
  if (isSimlockError(error)) return ERROR_TABLE[error.code].cliExitCode;
  return 1;
}

export async function asDaemonRefusal(error: unknown): Promise<unknown> {
  const { isSimlockError } = await import("../contract/errors/index.js");
  return isSimlockError(error) && error.kind !== "transport" ? error : undefined;
}

export async function asUsageIfRefused(error: unknown): Promise<unknown> {
  const { isSimlockError } = await import("../contract/errors/index.js");
  if (
    isSimlockError(error) &&
    (error.code === "PASSTHROUGH_REFUSED" || error.code === "UNKNOWN_PASSTHROUGH_TOOL")
  ) {
    return new UsageError(error.message);
  }
  return error;
}
